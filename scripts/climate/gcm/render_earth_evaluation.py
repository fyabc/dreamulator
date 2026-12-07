"""Export Earth climate layers and Chinese comparisons with the observations."""

from __future__ import annotations

import json
import shutil
from typing import TYPE_CHECKING

import numpy as np

from dreamulator.gcm.earth_evaluation import koppen_from_monthly
from dreamulator.gcm.fields import file_sha256
from dreamulator.map.export import render_value_layer, save_rgba_png
from dreamulator.map.palettes import continuous_scale, hex_to_rgb, koppen_colors

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.gcm.native_partition import GaussianParentPartition
    from scripts.climate.score_earth_models import NativeObservation


TITLE = {
    "reference": "真实地球（1981–2010 年）",
    "ebm": "EBM 近地气温与气候",
    "native_eps_t21": "原生 EPS T21",
    "browser_eps_t21": "浏览器 OurWebEPS T21",
}
QUANTITIES = (
    ("temperature_c", "temperature", "年平均气温（°C）", "RdYlBu_r", -40, 40, 20),
    ("precipitation_mm_day", "precipitation", "年平均降水（毫米/日）", "YlGnBu", 0, 12, 4),
    ("slp_annual_hpa", "slp", "年平均海平面气压（百帕）", "RdYlBu_r", 980, 1040, 15),
)


def annual(values: np.ndarray) -> np.ndarray:
    """Average equal-duration seasonal means and keep saved annual fields as supplied."""
    return values.mean(axis=0) if values.ndim == 2 else values


def rectilinear_pixel_indices(
    latitude_edges: np.ndarray, longitude_edges: np.ndarray, width: int, height: int
) -> np.ndarray:
    """Index native cells at equirectangular pixel centres, including the periodic seam."""
    lat = 90 - (np.arange(height) + 0.5) * 180 / height
    lon = -180 + (np.arange(width) + 0.5) * 360 / width
    start = longitude_edges[0]
    row = np.searchsorted(latitude_edges, lat, side="right") - 1
    col = np.searchsorted(longitude_edges, start + (lon - start) % 360, side="right") - 1
    return row[:, None] * (len(longitude_edges) - 1) + col


def climate_png(
    path: Path,
    name: str,
    values: np.ndarray,
    indices: np.ndarray,
    low: float,
    high: float,
    *,
    annual_mean: bool,
) -> None:
    """Write one numeric layer using the shared graphic scales."""
    if name == "precipitation_mm_day" and annual_mean:
        rgba = render_value_layer(
            values,
            indices,
            continuous_scale("precip"),
            lambda rain: np.log10(1 + 365.25 * rain) / np.log10(30_001),
        )
    else:
        rgba = render_value_layer(
            values,
            indices,
            continuous_scale("precip" if name == "precipitation_mm_day" else "temperature"),
            lambda value: (value - low) / (high - low),
        )
    save_rgba_png(rgba, path)


def export_native_references(
    output: Path,
    fields: dict[str, NativeObservation],
    month_days: np.ndarray,
    reference_period: tuple[int, int],
) -> None:
    """Draw annual NOAA observations using their own source cells and existing palettes."""
    directory = output / "reference" / "native-layers"
    directory.mkdir(parents=True, exist_ok=True)
    width, height = 2048, 1024
    metadata = {}
    for key, filename, _, _, low, high, _ in QUANTITIES:
        if key not in fields:
            continue
        field = fields[key]
        values = np.average(field.monthly, axis=0, weights=month_days)
        indices = rectilinear_pixel_indices(
            field.latitude_edges, field.longitude_edges, width, height
        )
        climate_png(
            directory / f"{filename}.png", key, values.ravel(), indices, low, high, annual_mean=True
        )
        metadata[filename] = {
            "source": str(field.source),
            "source_sha256": file_sha256(field.source),
            "native_grid": {"longitude_count": values.shape[1], "latitude_count": values.shape[0]},
            "value_units": field.units,
        }
    (directory / "metadata.json").write_text(
        json.dumps(
            {
                "reference_period": reference_period,
                "raster_pixels": [width, height],
                "spatial_sampling": "constant value within each original source cell",
                "fields": metadata,
            },
            indent=2,
            allow_nan=False,
        )
        + "\n",
        encoding="utf-8",
    )


def export_climate_pngs(
    output: Path,
    grid: GaussianParentPartition,
    land: np.ndarray,
    datasets: dict[str, dict[str, np.ndarray]],
    reference_layers: Path | None,
) -> None:
    """Use the map palettes to export native evaluation cells without smoothing them."""
    lon_edges = (np.arange(grid.shape[1] + 1) - 0.5) * 360 / grid.shape[1]
    indices = rectilinear_pixel_indices(np.degrees(np.arcsin(grid.mu_edges)), lon_edges, 2048, 1024)
    palette = koppen_colors()
    for name, fields in datasets.items():
        directory = output / name / "layers"
        directory.mkdir(parents=True, exist_ok=True)
        for key, filename, _, _, low, high, _ in QUANTITIES:
            if key not in fields:
                continue
            climate_png(
                directory / f"{filename}.png",
                key,
                annual(fields[key]),
                indices,
                low,
                high,
                annual_mean=fields[key].ndim == 2,
            )
        if name != "reference" and fields["temperature_c"].ndim == 2:
            codes = koppen_from_monthly(
                fields["temperature_c"].T,
                fields["precipitation_mm_day"].T * (365.25 / 12),
                land >= 0.5,
            )
            colors = np.zeros((codes.size, 4), dtype=np.uint8)
            for code, color in palette.items():
                colors[codes == code] = (*hex_to_rgb(color), 255)
            save_rgba_png(colors[indices], directory / "koppen.png")
        elif name == "reference" and reference_layers is not None:
            for filename in ("terrain.png", "koppen.png"):
                shutil.copyfile(reference_layers / filename, directory / filename)


def draw_climate_comparison(
    output: Path,
    grid: GaussianParentPartition,
    land: np.ndarray,
    reference: dict[str, np.ndarray],
    fields: dict[str, np.ndarray],
    model_label: str,
    *,
    reference_label: str = TITLE["reference"],
    difference_label: str = "模型减观测",
    annual_means: bool = True,
    title: str | None = None,
) -> None:
    """Compare monthly climate fields with a reference and show the signed difference."""
    import matplotlib

    matplotlib.use("Agg")
    from matplotlib import font_manager
    from matplotlib import pyplot as plt

    font = font_manager.FontProperties(
        family=["Noto Sans CJK SC", "Microsoft YaHei", "PingFang SC"]
    )
    font_name = font_manager.FontProperties(
        fname=font_manager.findfont(font, fallback_to_default=False)
    )
    rows = [
        item for item in QUANTITIES if item[0] in reference and (annual_means or item[0] in fields)
    ]
    lon = (np.arange(grid.shape[1] + 2) - (grid.shape[1] + 1) / 2) * (360 / grid.shape[1])
    lat = np.degrees(np.arcsin(grid.mu_edges))

    def wrap(values: np.ndarray) -> np.ndarray:
        grid_values = np.roll(values.reshape(grid.shape), grid.shape[1] // 2, axis=1)
        return np.column_stack((grid_values, grid_values[:, 0]))

    coast = wrap(land)
    with matplotlib.rc_context({"font.family": font_name.get_name()}):
        fig, axes = plt.subplots(
            len(rows),
            3,
            figsize=(14.4, 3.1 * len(rows)),
            layout="constrained",
            sharex=True,
            sharey=True,
            squeeze=False,
        )
        default_title = "地球年平均气候对比" if annual_means else "地球单日结果与同期月气候态"
        fig.suptitle(title or default_title, fontsize=16)
        for row, (key, _, label, cmap, low, high, limit) in enumerate(rows):
            observed = annual(reference[key])
            modelled = annual(fields[key]) if key in fields else None
            bias = modelled - observed if modelled is not None else None
            for col, (name, values) in enumerate(
                zip(
                    (reference_label, model_label, difference_label),
                    (observed, modelled, bias),
                    strict=True,
                )
            ):
                ax = axes[row, col]
                if row == 0:
                    ax.set_title(name, fontsize=11)
                if values is not None:
                    colors, bounds = (
                        ("RdBu_r", (-limit, limit)) if col == 2 else (cmap, (low, high))
                    )
                    ax.pcolormesh(
                        lon,
                        lat,
                        np.ma.masked_invalid(wrap(values)),
                        cmap=colors,
                        vmin=bounds[0],
                        vmax=bounds[1],
                    )
                else:
                    ax.text(
                        0.5,
                        0.5,
                        "缺少同口径数据",
                        ha="center",
                        va="center",
                        transform=ax.transAxes,
                        color="#575c68",
                    )
                ax.contour(
                    (lon[1:] + lon[:-1]) / 2,
                    grid.latitude[:: grid.shape[1]],
                    coast,
                    levels=[0.5],
                    colors="0.18",
                    linewidths=0.45,
                    alpha=0.60,
                )
                ax.set(
                    xlim=(-180, 180),
                    ylim=(-90, 90),
                    xticks=[-180, -90, 0, 90, 180],
                    yticks=[-90, -45, 0, 45, 90],
                )
                if col == 0:
                    ax.set_ylabel("纬度（°）")
                if row == len(rows) - 1:
                    ax.set_xlabel("经度（°）")
            climate = matplotlib.cm.ScalarMappable(
                norm=matplotlib.colors.Normalize(low, high), cmap=cmap
            )
            difference = matplotlib.cm.ScalarMappable(
                norm=matplotlib.colors.Normalize(-limit, limit),
                cmap="RdBu_r",
            )
            if not annual_means:
                label = label.removeprefix("年平均")
            fig.colorbar(climate, ax=axes[row, :2], label=label, extend="both", shrink=0.85)
            fig.colorbar(
                difference, ax=axes[row, 2], label=f"{label}差值", extend="both", shrink=0.85
            )
        fig.savefig(output, dpi=160)
        plt.close(fig)
