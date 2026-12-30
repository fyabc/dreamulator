"""Whole-planet geological atlas maps (GPlates-style acceptance sheets).

The atlas is a set of standard reference views over one built mesh: plate
boundary types, crust type and coastlines, hypsometric elevation, and the
plate partition.  It is deliberately separate from ``map layers``: those
layers are single-field rasters matched byte-for-byte to the frontend palette,
while the atlas composes several fields with graticules, legends, labels and
an equal-area projection.
"""

from __future__ import annotations

import colorsys
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np

from .pipeline_types import xyz_to_lonlat

if TYPE_CHECKING:
    from dreamulator.map.models import SurfaceGrid

BOUNDARY_COLORS = {
    "convergent": "#d62728",
    "divergent": "#1f8a4c",
    "transform": "#e0a800",
}
ATLAS_MAPS = ("boundary-types", "crust", "elevation", "plates")


def _font_properties(font_path: Path | None) -> Any:
    from matplotlib.font_manager import FontProperties, findfont

    if font_path is not None and Path(font_path).exists():
        return FontProperties(fname=str(font_path))
    for family in (
        "Microsoft YaHei",
        "Noto Sans CJK SC",
        "Source Han Sans SC",
        "SimHei",
        "WenQuanYi Zen Hei",
    ):
        try:
            path = findfont(FontProperties(family=family), fallback_to_default=False)
        except Exception:  # noqa: BLE001 - font lookup is best effort
            continue
        if path and Path(path).exists():
            return FontProperties(fname=path)
    return None


def _mollweide_xy(lam: Any, phi: Any) -> tuple[np.ndarray, np.ndarray]:
    lam = np.asarray(lam, float)
    phi = np.asarray(phi, float)
    theta = phi.copy()
    for _ in range(8):
        denom = 2.0 + 2.0 * np.cos(2.0 * theta)
        denom = np.where(np.abs(denom) < 1e-12, 1e-12, denom)
        theta = theta - (2.0 * theta + np.sin(2.0 * theta) - np.pi * np.sin(phi)) / denom
    return 2.0 * np.sqrt(2.0) / np.pi * lam * np.cos(theta), np.sqrt(2.0) * np.sin(theta)


def _base_axes(title: str, font: Any) -> tuple[Any, Any]:
    import matplotlib.pyplot as plt

    fig, ax = plt.subplots(figsize=(14, 7.6))
    ax.set_facecolor("#fbfbfb")
    ax.set_aspect("equal")
    ax.set_xlim(-2.86, 2.86)
    ax.set_ylim(-1.45, 1.45)
    ax.set_xticks([])
    ax.set_yticks([])
    for spine in ax.spines.values():
        spine.set_visible(False)
    for lon_deg in range(-150, 180, 30):
        lam = np.deg2rad(lon_deg)
        phi = np.linspace(-np.pi / 2, np.pi / 2, 200)
        x, y = _mollweide_xy(np.full_like(phi, lam), phi)
        ax.plot(
            x,
            y,
            color="#9e9e9e",
            lw=0.4,
            ls=(0, (2, 2)),
            alpha=0.8,
            zorder=8,
        )
        lx, ly = _mollweide_xy(lam, np.deg2rad(-72.0))
        label = "0°" if lon_deg == 0 else f"{abs(lon_deg)}°{'E' if lon_deg > 0 else 'W'}"
        ax.text(
            float(lx),
            float(ly),
            label,
            ha="center",
            va="top",
            fontsize=6,
            color="#555555",
            fontproperties=font,
            zorder=9,
            bbox={"boxstyle": "round,pad=0.05", "fc": "white", "alpha": 0.55, "lw": 0},
        )
    for lat_deg in (-60, -30, 0, 30, 60):
        phi = np.deg2rad(lat_deg)
        lam = np.linspace(-np.pi, np.pi, 400)
        x, y = _mollweide_xy(lam, np.full_like(lam, phi))
        ax.plot(
            x,
            y,
            color="#9e9e9e",
            lw=0.4,
            ls=(0, (2, 2)),
            alpha=0.8,
            zorder=8,
        )
        lx, ly = _mollweide_xy(np.deg2rad(4.0), phi)
        label = "0°" if lat_deg == 0 else f"{abs(lat_deg)}°{'N' if lat_deg > 0 else 'S'}"
        ax.text(
            float(lx),
            float(ly),
            label,
            ha="left",
            va="center",
            fontsize=6,
            color="#555555",
            fontproperties=font,
            zorder=9,
            bbox={"boxstyle": "round,pad=0.05", "fc": "white", "alpha": 0.55, "lw": 0},
        )
    t = np.linspace(-np.pi / 2, np.pi / 2, 400)
    lam = np.linspace(-np.pi, np.pi, 800)
    lam_grid, lat_grid = np.meshgrid(lam, t)
    x, y = _mollweide_xy(lam_grid, lat_grid)
    ax.plot(x[:, 0], y[:, 0], color="#555555", lw=0.9)
    ax.plot(x[:, -1], y[:, -1], color="#555555", lw=0.9)
    ax.set_title(title, fontproperties=font, fontsize=14, pad=14) if font else ax.set_title(
        title, fontsize=14, pad=14
    )
    return fig, ax


def _plate_boundary_segments(
    mesh: SurfaceGrid,
    pid: np.ndarray,
    btype: np.ndarray,
    lon: np.ndarray,
    lat: np.ndarray,
) -> dict[str, list[list[tuple[float, float]]]]:
    """Projected cross-plate edges grouped by boundary type.

    A plate boundary is drawn as the mesh edge between two neighbouring cells
    of different plates, so the line follows the actual partition rather than
    a fitted curve.  Dateline-crossing edges are skipped (Mollweide would wrap
    them across the map).
    """
    n = mesh.num_cells
    segments: dict[str, list[list[tuple[float, float]]]] = {kind: [] for kind in BOUNDARY_COLORS}
    for i, cell in enumerate(mesh.cells):
        for j in cell.neighbors:
            if not (0 <= j < n) or i >= j or pid[j] == pid[i]:
                continue
            if abs(float(lon[j]) - float(lon[i])) > np.pi:
                continue
            kind = btype[i] if btype[i] in BOUNDARY_COLORS else btype[j]
            if kind not in BOUNDARY_COLORS:
                kind = "transform"
            x1, y1 = _mollweide_xy(lon[i], lat[i])
            x2, y2 = _mollweide_xy(lon[j], lat[j])
            segments[kind].append([(float(x1), float(y1)), (float(x2), float(y2))])
    return segments


def _boundary_and_coast_masks(mesh: SurfaceGrid) -> tuple[np.ndarray, np.ndarray]:
    n = mesh.num_cells
    pid = np.array([c.plate_id or "" for c in mesh.cells])
    elev = np.array([c.elevation for c in mesh.cells])
    boundary = np.zeros(n, dtype=bool)
    coast = np.zeros(n, dtype=bool)
    for i, cell in enumerate(mesh.cells):
        for nb in cell.neighbors:
            if not (0 <= nb < n):
                continue
            if pid[nb] != pid[i]:
                boundary[i] = True
            if elev[i] >= 0.0 and elev[nb] < 0.0:
                coast[i] = True
    return boundary, coast


def _legend(ax: Any, font: Any, include_coast: bool = True) -> None:
    from matplotlib.lines import Line2D

    handles = [
        Line2D([], [], color=color, lw=2.0, label=kind) for kind, color in BOUNDARY_COLORS.items()
    ]
    if include_coast:
        handles.append(Line2D([], [], color="#1f4e79", lw=1.2, label="coastline"))
    ax.legend(
        handles=handles,
        loc="lower left",
        fontsize=9,
        framealpha=0.92,
        prop=font,
        title="Legend",
        title_fontproperties=font,
    )


def render_atlas(
    mesh: SurfaceGrid,
    label: str,
    output_dir: Path,
    *,
    maps: tuple[str, ...] = ATLAS_MAPS,
    dpi: int = 180,
    font_path: Path | None = None,
) -> list[Path]:
    """Render the standard atlas sheets for *mesh* into *output_dir*.

    Args:
        mesh: Built CVT mesh carrying elevation, crust and plate fields.
        label: Title prefix, usually ``world/planet``.
        output_dir: Directory for the PNG files (created if needed).
        maps: Subset of ``ATLAS_MAPS``.
        dpi: Raster resolution.
        font_path: Optional CJK font file; otherwise a common system font is
            looked up.

    Returns:
        Paths of the written images.
    """
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.colors import LinearSegmentedColormap, ListedColormap

    from .export import build_export_tree

    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    font = _font_properties(font_path)

    lon = np.deg2rad(np.array([c.lon for c in mesh.cells]))
    lat = np.deg2rad(np.array([c.lat for c in mesh.cells]))
    xyz = np.asarray(mesh.cell_xyz, float)
    xyz = xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-12)
    elev = np.array([c.elevation for c in mesh.cells])
    pid = np.array([c.plate_id or "" for c in mesh.cells])
    btype = np.array([c.boundary_type or "" for c in mesh.cells])
    crust = np.array([c.crust_type or "" for c in mesh.cells])
    area = np.array([c.area_km2 for c in mesh.cells], dtype=np.float64)
    total = float(area.sum())
    boundary, coast = _boundary_and_coast_masks(mesh)

    res_x, res_y = 1400, 700
    lo = np.linspace(-np.pi, np.pi, res_x)
    la = np.linspace(-np.pi / 2, np.pi / 2, res_y)
    lg, lb = np.meshgrid(lo, la)
    pts = np.stack([np.cos(lb) * np.cos(lg), np.sin(lb), np.cos(lb) * np.sin(lg)], axis=-1).reshape(
        -1, 3
    )
    idx = build_export_tree(mesh).query(pts)[1].reshape(lb.shape)
    xg, yg = _mollweide_xy(lg, lb)
    written: list[Path] = []

    def save(fig: Any, name: str) -> None:
        path = output_dir / f"{name}.png"
        fig.tight_layout()
        fig.savefig(path, dpi=dpi)
        plt.close(fig)
        written.append(path)

    if "boundary-types" in maps:
        fig, ax = _base_axes(f"{label} plate boundary types (Mollweide)", font)
        for kind, color in BOUNDARY_COLORS.items():
            ids = np.flatnonzero(boundary & (btype == kind))
            ax.scatter(*_mollweide_xy(lon[ids], lat[ids]), s=0.8, c=color, linewidths=0, zorder=3)
        _legend(ax, font, include_coast=False)
        save(fig, "boundary-types")

    if "crust" in maps:
        fig, ax = _base_axes(f"{label} crust type and coastline", font)
        code = (crust == "continental").astype(int)
        ax.pcolormesh(
            xg,
            yg,
            code[idx],
            cmap=ListedColormap(["#cfe3f2", "#efe6cf"]),
            vmin=0,
            vmax=1,
            shading="auto",
            zorder=1,
        )
        for kind, color in BOUNDARY_COLORS.items():
            ids = np.flatnonzero(boundary & (btype == kind))
            ax.scatter(*_mollweide_xy(lon[ids], lat[ids]), s=0.6, c=color, linewidths=0, zorder=3)
        ax.scatter(
            *_mollweide_xy(lon[coast], lat[coast]), s=0.5, c="#1f4e79", linewidths=0, zorder=4
        )
        _legend(ax, font)
        save(fig, "crust")

    if "elevation" in maps:
        hyps = LinearSegmentedColormap.from_list(
            "hyps",
            [
                (0.00, "#08306b"),
                (0.25, "#2171b5"),
                (0.42, "#9ecae1"),
                (0.50, "#d9ead3"),
                (0.54, "#f3efe0"),
                (0.62, "#c7e9b4"),
                (0.74, "#74c476"),
                (0.86, "#9c7a5b"),
                (1.00, "#f7f7f7"),
            ],
        )
        fig, ax = _base_axes(f"{label} elevation and land-sea (m)", font)
        image = ax.pcolormesh(
            xg, yg, elev[idx], cmap=hyps, vmin=-7000, vmax=5500, shading="auto", zorder=1
        )
        ax.scatter(
            *_mollweide_xy(lon[coast], lat[coast]), s=0.5, c="#1f4e79", linewidths=0, zorder=3
        )
        from matplotlib.collections import LineCollection

        boundary_segs = _plate_boundary_segments(mesh, pid, btype, lon, lat)
        all_segs = [seg for segs in boundary_segs.values() for seg in segs]
        if all_segs:
            ax.add_collection(
                LineCollection(all_segs, colors="white", linewidths=1.2, alpha=0.75, zorder=5)
            )
        for kind, color in BOUNDARY_COLORS.items():
            if boundary_segs[kind]:
                ax.add_collection(
                    LineCollection(
                        boundary_segs[kind],
                        colors=color,
                        linewidths=0.7,
                        alpha=0.95,
                        zorder=6,
                    )
                )
        _legend(ax, font)
        cbar = fig.colorbar(image, ax=ax, orientation="horizontal", fraction=0.035, pad=0.06)
        cbar.set_label("elevation (m)", fontproperties=font, fontsize=9)
        cbar.ax.tick_params(labelsize=8)
        save(fig, "elevation")

    if "plates" in maps:
        names = sorted(set(pid))
        palette = []
        for i in range(len(names)):
            hue = (i * 0.61803398875) % 1.0
            palette.append(colorsys.hsv_to_rgb(hue, 0.42 + 0.12 * ((i * 7) % 3) / 2.0, 0.98))
        code = {name: i for i, name in enumerate(names)}
        codes = np.array([code[name] for name in pid])
        shares = {name: float(area[pid == name].sum() / total) for name in names}
        ranked = sorted(shares, key=lambda name: -shares[name])
        fig, ax = _base_axes(f"{label} plate partition", font)
        ax.pcolormesh(
            xg,
            yg,
            codes[idx],
            cmap=ListedColormap(palette),
            alpha=0.72,
            shading="auto",
            zorder=1,
        )
        ax.scatter(
            *_mollweide_xy(lon[coast], lat[coast]),
            s=0.35,
            c="#1f4e79",
            alpha=0.8,
            linewidths=0,
            zorder=2,
        )
        ax.scatter(
            *_mollweide_xy(lon[boundary], lat[boundary]),
            s=0.3,
            c="#263238",
            alpha=0.55,
            linewidths=0,
            zorder=3,
        )
        for rank, name in enumerate(ranked[:10], 1):
            ids = np.flatnonzero(pid == name)
            ctr = xyz[ids].mean(0)
            ctr /= np.linalg.norm(ctr)
            clon, clat = xyz_to_lonlat(ctr[0], ctr[1], ctr[2])
            x, y = _mollweide_xy(clon, clat)
            ax.text(
                x,
                y,
                f"#{rank} {100 * shares[name]:.0f}%",
                ha="center",
                va="center",
                fontsize=6.5,
                fontproperties=font,
                zorder=5,
                bbox={"boxstyle": "round,pad=0.15", "fc": "white", "alpha": 0.65, "lw": 0},
            )
        _legend(ax, font)
        save(fig, "plates")

    return written
