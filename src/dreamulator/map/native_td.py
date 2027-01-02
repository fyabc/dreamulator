"""Transfer fixed TD detail onto a verified inland parent, never the model's drainage."""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Any, cast

import numpy as np
from scipy.ndimage import gaussian_filter

from dreamulator.utils.resources import worker_budget

from .native_adoption import adopt_detail, detail_band
from .native_spline import parent_means, row_weights
from .refinement_grid import (
    DEFAULT_BLEND_KM,
    RefinementChartSpec,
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
    from .cube_grid import CubeGrid
    from .cube_pair import CubePair
    from .inland_review import Box
    from .native_e3 import E3Field
    from .refinement_store import TileProvider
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


def model_identity(tier: str) -> dict[str, Any]:
    from .td_canvas_build import DEFAULT_GENERATION

    if tier not in ("90m", "30m"):
        raise ValueError("TD detail requires the 90m or 30m tier")
    return {
        "generator": GENERATOR,
        "model": get_tier(tier).model_id,
        "model_revision": DEFAULT_GENERATION["model_revision"]
        if tier == "90m"
        else "9ef8030cb805b433b98ec25c5dddefbac07a9e26",
        "seed": recipe_constants()["seed"]["default"],
    }


def check_td_domain(lat: np.ndarray, lon: np.ndarray, high: float) -> None:
    if not np.isfinite(lat).all() or not np.isfinite(lon).all():
        raise ValueError("Expected finite TD coordinates")
    if np.max(np.abs(lat)) >= high or np.ptp(lon) > 180:
        raise ValueError("Native TD requires nonpolar latitude belts without date-line wrap")


def cube_generator(grid: CubeGrid, tier: str, base: CubePair | None) -> str:
    """Resolve the wire-level model choice without changing any existing recipe."""
    from .native_e3 import E3Field
    from .parent_flow import ParentField

    depth, ratio, generator = {
        "90m": (3, 8, ParentField.GENERATOR),
        "30m": (4, 3, E3Field.GENERATOR),
    }[tier]
    preferred = generator if grid.level(depth).ratio == ratio else GENERATOR
    if base is not None:
        for level in base.manifest["levels"]:
            if level["depth"] != depth:
                continue
            if not level.get("td"):
                raise ValueError("Cannot change an existing cube terrain generator")
            recipes = {record.get("generator") for record in level["td"]}
            if recipes == {GENERATOR}:
                return GENERATOR
            if preferred == E3Field.GENERATOR and recipes == {E3Field.LEGACY_GENERATOR}:
                return E3Field.LEGACY_GENERATOR
            if recipes != {preferred}:
                raise ValueError("Unknown cube TD recipe")
    return preferred


class TDField:
    """One immutable model recipe and a private inference cache for one build and tier."""

    @classmethod
    def for_cube(
        cls,
        store: TerrainPyramid,
        tier: str,
        checkout: Path | None,
        directory: Path,
        base: CubePair | None,
    ) -> TDField | E3Field:
        from .native_e3 import E3Field
        from .parent_flow import ParentField

        if store.grid is None:
            raise ValueError("Expected a cube model grid")
        generator = cube_generator(store.grid, tier, base)
        if generator in E3Field.GENERATORS:
            return E3Field(store, generator=generator)
        if generator == ParentField.GENERATOR:
            return ParentField(store, tier, checkout, directory)
        return cls(store, tier, checkout, directory)

    def __init__(
        self, store: TerrainPyramid, tier: str, checkout: Path | None, directory: Path
    ) -> None:
        self.store = store
        self.tier = tier
        self.directory = directory / tier
        self.identity = model_identity(tier)
        spec = get_tier(tier)
        self.grid = make_global_grid(store.meta["radius_km"], coarse_km=spec.coarse_km)
        self.tiles = RefinementStore(
            self.directory / "tiles",
            self.grid,
            planet_id=store.planet.name,
            pixels_per_cell=spec.pixels_per_cell,
        )
        self.checkout = checkout
        self.conditioning: dict[str, dict[str, str]] = {}

    @cached_property
    def provider(self) -> TileProvider:
        return make_td_tile_provider(
            self.store.planet,
            self.directory,
            self.directory / "cache",
            tier_id=self.tier,
            seed=self.identity["seed"],
            td_repo=self.checkout,
            mode="redraw",
            model_revision=self.identity["model_revision"],
        )

    def _prepare(self, chart: RefinementChartSpec) -> dict[str, str]:
        elevation = self.store.elevation_m
        if elevation is None:
            elevation, _, truth_hash = _load_truth_elevation(self.store.planet)
            if truth_hash != self.store.meta["pixels_sha256"]:
                raise ValueError("TD conditioning belongs to a different root surface")
        channels = _chart_channels(
            chart,
            elevation,
            elevation.shape[-2],
            elevation.shape[-1],
            *_load_climate_cells(self.store.planet)[:-1],
            0,
            chart.height,
            0,
            chart.width,
        )
        cast("Any", np.savez)(self.directory / f"{chart.chart_id}.npz", **channels)
        return {key: _array_sha256(field) for key, field in channels.items()}

    def belt_weights(self, lat: np.ndarray, lon: np.ndarray) -> dict[str, np.ndarray]:
        check_td_domain(lat, lon, self.grid.band_edges_deg[1])
        overlap_km = self.grid.radius_km * np.radians(self.grid.overlap_deg)
        return self.grid.boundary_weights(lat, band_km=min(DEFAULT_BLEND_KM, 2 * overlap_km))

    def sample(self, lat: np.ndarray, lon: np.ndarray) -> tuple[np.ndarray, dict[str, Any]]:
        """Blend absolute elevations before extracting detail on the shared parent support."""
        weights = self.belt_weights(lat, lon)
        active = [
            chart
            for chart in self.grid.charts
            if chart.kind == "belt" and weights[chart.chart_id].any()
        ]
        if len(active) == 1:
            chart = active[0]
            donor, count = self._sample_belt(chart, lat, lon)
            conditioning = self.conditioning[chart.chart_id]
        else:
            lat, lon = np.broadcast_arrays(lat, lon)
            total = np.zeros(lat.shape, dtype=np.float64)
            mass = np.zeros_like(total)
            count = 0
            conditioning = {}
            for chart in active:
                weight = np.broadcast_to(weights[chart.chart_id], lat.shape)
                mask = weight > 0
                part, blocks = self._sample_belt(chart, lat[mask], lon[mask])
                total[mask] += weight[mask].astype(float) * part
                mass[mask] += weight[mask]
                count += blocks
                for key, value in self.conditioning[chart.chart_id].items():
                    conditioning[f"{chart.chart_id}.{key}"] = value
            donor = (total / mass).astype(np.float32)
        return donor, {
            **self.identity,
            "chart": "+".join(chart.chart_id for chart in active),
            "tiles": count,
            "donor": _array_sha256(donor),
            "conditioning": conditioning,
        }

    def _sample_belt(
        self, chart: RefinementChartSpec, lat: np.ndarray, lon: np.ndarray
    ) -> tuple[np.ndarray, int]:
        worker_budget(
            256 * (chart.width * chart.height + np.broadcast(lat, lon).size) + 2**30,
            cap=1,
            memory_fraction=0.5,
        )
        provider = self.provider
        if chart.chart_id not in self.conditioning:
            self.conditioning[chart.chart_id] = self._prepare(chart)
        try:
            donor, hits, jobs = self.tiles._sample_chart_window(
                chart,
                lat,
                lon,
                tier_id=self.tier,
                profile_id="native",
                provider=provider,
                cache_tiles=self.store.grid is not None,
            )
        except subprocess.CalledProcessError as error:
            raise ValueError(
                f"TD {self.tier} worker failed; check the checkout, model and device"
            ) from error
        return donor, hits + jobs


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
        top, left, bottom, right = crop
        step = store.step / factor
        lat = 90 - (np.arange(top * factor, bottom * factor) + 0.5) * step
        lon = (np.arange(left * factor, right * factor) + 0.5) * step - 180
        if left < 0 or right > store.truth.width:
            raise ValueError("Native TD requires nonpolar latitude belts without date-line wrap")
        with TemporaryDirectory() as temporary:
            field = TDField(store, tier, self.checkout, Path(temporary))
            donor, record = field.sample(lat[:, None], lon[None, :])
        scale = factor // ratio
        weights = row_weights(top * scale, len(parent), store.truth.height * scale, ratio)
        return transfer(parent, spline, donor, weights), record
