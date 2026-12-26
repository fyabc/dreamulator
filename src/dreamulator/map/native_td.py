"""Transfer fixed TD detail onto a verified inland parent, never the model's drainage."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any, cast

import numpy as np
from scipy.ndimage import gaussian_filter

from dreamulator.utils.resources import worker_budget

from .native_adoption import adopt_detail, detail_band
from .native_spline import parent_means, row_weights
from .refinement_grid import (
    _array_sha256,
    _chart_channels,
    _load_climate_cells,
    _load_truth_elevation,
    _sample_bilinear,
    make_global_grid,
)
from .refinement_store import RefinementStore
from .refinement_tiers import get_tier, make_td_tile_provider
from .td_core import recipe_constants

if TYPE_CHECKING:
    from .inland_review import Box
    from .terrain_pyramid import TerrainPyramid

GENERATOR = "native-td-detail-v1"


def _energy(grid: np.ndarray) -> np.ndarray:
    vertical, horizontal = np.gradient(grid.astype(float))
    return np.asarray(gaussian_filter(vertical**2 + horizontal**2, 1))


def _rim(length: int, ratio: int) -> np.ndarray:
    """Fade over the shortest wavelength resolved by the parent, not over model tiles."""
    index = np.arange(length)
    phase = np.minimum(1, np.minimum(index, index[::-1]) / (2 * ratio))
    return np.asarray(phase**2 * (3 - 2 * phase))


def local_gain(parent: np.ndarray, donor: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Limit shortwave amplitude by the ratio of local RMS parent-scale gradients."""
    ratio = weights.shape[1]
    energy = _energy(parent_means(donor, weights))
    gain = np.sqrt(_energy(parent) / np.maximum(energy, 1e-12)).clip(0, 1)
    rows, cols = [(np.arange(size) + 0.5) / ratio - 0.5 for size in donor.shape]
    return _sample_bilinear(gain, rows[:, None], cols[None, :], wrap_x=False)


def transfer(
    parent: np.ndarray, spline: np.ndarray, donor: np.ndarray, weights: np.ndarray
) -> np.ndarray:
    """Keep the spline fitted on the full parent support, even for a cropped core."""
    if donor.shape != spline.shape or min(parent.shape) < 2 or not np.isfinite(donor).all():
        raise ValueError("Expected a finite TD field on the native child grid")
    ratio = weights.shape[1]
    rows, cols = donor.shape
    local = (
        local_gain(parent, donor, weights) * _rim(rows, ratio)[:, None] * _rim(cols, ratio)[None, :]
    )
    inherited = spline + detail_band(donor, weights)
    return adopt_detail(parent, spline, inherited, local, weights)


@dataclass(frozen=True)
class NativeTD:
    levels: tuple[str, ...]
    checkout: Path | None = None

    def generate(
        self,
        store: TerrainPyramid,
        tier: str,
        crop: Box,
        factor: int,
        parent: np.ndarray,
        spline: np.ndarray,
        ratio: int,
    ) -> tuple[np.ndarray, dict[str, Any]]:
        from .td_canvas_build import DEFAULT_GENERATION

        spec = get_tier(tier)
        revision = (
            DEFAULT_GENERATION["model_revision"]
            if tier == "90m"
            else "9ef8030cb805b433b98ec25c5dddefbac07a9e26"
        )
        seed = recipe_constants()["seed"]["default"]
        top, left, bottom, right = crop
        step = store.step / factor
        lat = 90 - (np.arange(top * factor, bottom * factor) + 0.5) * step
        lon = (np.arange(left * factor, right * factor) + 0.5) * step - 180
        grid = make_global_grid(store.meta["radius_km"], coarse_km=spec.coarse_km)
        chart = grid.chart(grid.select_chart(float(lat[0])))
        if (
            chart.kind != "belt"
            or grid.select_chart(float(lat[-1])) != chart.chart_id
            or (left < 0 or right > store.truth.width)
        ):
            raise ValueError("Native TD requires one nonpolar latitude belt without date-line wrap")
        worker_budget(
            256 * (chart.width * chart.height + spline.size) + 2**30, cap=1, memory_fraction=0.5
        )
        with TemporaryDirectory() as temporary:
            directory = Path(temporary)
            tiles = RefinementStore(directory / "tiles", grid, planet_id=store.planet.name)
            provider = make_td_tile_provider(
                store.planet,
                directory,
                directory / "cache",
                tier_id=tier,
                seed=seed,
                td_repo=self.checkout,
                mode="redraw",
                model_revision=revision,
            )
            elevation, _, truth_hash = _load_truth_elevation(store.planet)
            if truth_hash != store.meta["pixels_sha256"]:
                raise ValueError("TD conditioning belongs to a different root surface")
            channels = _chart_channels(
                chart,
                elevation,
                store.truth.height,
                store.truth.width,
                *_load_climate_cells(store.planet)[:-1],
                0,
                chart.height,
                0,
                chart.width,
            )
            cast("Any", np.savez)(directory / f"{chart.chart_id}.npz", **channels)
            try:
                donor, _, jobs = tiles._sample_chart_window(
                    chart,
                    lat[:, None],
                    lon[None, :],
                    tier_id=tier,
                    profile_id="native",
                    provider=provider,
                    cache_tiles=False,
                )
            except subprocess.CalledProcessError as error:
                raise ValueError(
                    f"TD {tier} worker failed; check the checkout, model and device"
                ) from error
        scale = factor // ratio
        weights = row_weights(top * scale, len(parent), store.truth.height * scale, ratio)
        ground = transfer(parent, spline, donor, weights)
        return ground, {
            "generator": GENERATOR,
            "model": spec.model_id,
            "model_revision": revision,
            "seed": seed,
            "chart": chart.chart_id,
            "tiles": jobs,
            "donor": _array_sha256(donor),
            "conditioning": {key: _array_sha256(field) for key, field in channels.items()},
        }
