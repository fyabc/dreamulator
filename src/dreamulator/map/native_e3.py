"""Frozen threefold residual inference on the routed parent, using CPU float32 convolutions."""

from __future__ import annotations

import hashlib
from io import BytesIO
from pathlib import Path
from typing import TYPE_CHECKING, Any

import numpy as np
from scipy.ndimage import laplace, uniform_filter
from scipy.special import expit

from .cube_grid import pixel_directions
from .refinement_grid import _array_sha256

if TYPE_CHECKING:
    from .cube_grid import Tile
    from .cube_refinement import CubeTerrain
    from .terrain_pyramid import TerrainPyramid

WEIGHTS = Path(__file__).with_name("e3_v1.npz")
REVISION = "928f4e6f9a08f3a30ee57f7e6616a43dce8f4c70333a6a742ac1a2168308ece8"
HALO = 32


def load_weights() -> dict[str, np.ndarray]:
    try:
        payload = WEIGHTS.read_bytes()
    except OSError as error:
        raise ValueError(f"Missing E3 inference asset: {WEIGHTS.name}") from error
    if hashlib.sha256(payload).hexdigest() != REVISION:
        raise ValueError(f"Unexpected E3 inference asset: {WEIGHTS.name}")
    with np.load(BytesIO(payload), allow_pickle=False) as data:
        return {key: data[key] for key in data}


def _features(parent: np.ndarray, pitch: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    padded = np.pad(parent, 1, mode="reflect")
    west = padded[1:-1, :-2] - parent
    east = padded[1:-1, 2:] - parent
    north = padded[:-2, 1:-1] - parent
    south = padded[2:, 1:-1] - parent
    horizontal, vertical = east + west, north + south
    cross = (padded[2:, 2:] - padded[2:, :-2] - padded[:-2, 2:] + padded[:-2, :-2]) / 4
    curvature = horizontal**2 + vertical**2 + 2 * cross**2
    neighborhood = np.pad(curvature, 2)
    total = np.zeros_like(curvature)
    rows, cols = parent.shape
    for down in range(5):
        for across in range(5):
            total += neighborhood[down : down + rows, across : across + cols]
    counts = [np.convolve(np.ones(size, "f4"), np.ones(5, "f4"), "same") for size in parent.shape]
    scale = np.sqrt(total / np.outer(*counts))
    unit = np.maximum(scale, 1e-3)
    features = np.stack(
        (
            horizontal / unit,
            vertical / unit,
            cross / unit,
            np.arcsinh((east - west) / (2 * unit)),
            np.arcsinh((south - north) / (2 * unit)),
            np.log1p(unit),
            (east - west) / float(2 * pitch[1]),
            (south - north) / float(2 * pitch[0]),
        ),
        axis=-1,
    )
    return features, scale


def _upsample(values: np.ndarray) -> np.ndarray:
    for axis in (0, 1):
        size = values.shape[axis]
        index = np.arange(2 * size)
        outer = np.clip(index // 2 + 2 * (index % 2) - 1, 0, size - 1)
        values = values.repeat(2, axis) * 0.75 + values.take(outer, axis) * 0.25
    return values


def _contract(matrix: np.ndarray, filters: np.ndarray, *, legacy: bool) -> np.ndarray:
    """Keep each pixel's reduction independent of the window shape, except on v1 replay."""
    if legacy:
        return np.asarray(matrix @ filters.T)
    return np.asarray(np.einsum("hwk,ok->hwo", matrix, filters, optimize=False))


def _network(
    features: np.ndarray, params: dict[str, np.ndarray], *, legacy: bool = False
) -> np.ndarray:
    def convolve(values: np.ndarray, name: str) -> np.ndarray:
        kernel = params[name + ".weight"]
        padded = np.pad(values, ((1, 1), (1, 1), (0, 0)))
        patches = np.lib.stride_tricks.sliding_window_view(padded, (3, 3), axis=(0, 1))
        matrix = patches.reshape(*values.shape[:2], -1)
        output = _contract(matrix, kernel.reshape(len(kernel), -1), legacy=legacy)
        if name != "out":
            output += params[name + ".bias"]
            output *= expit(output)
        return np.asarray(output)

    def block(values: np.ndarray, name: str) -> np.ndarray:
        return convolve(convolve(values, name + ".0"), name + ".2")

    direct = block(features, "input")
    rows, cols, channels = direct.shape
    pooled = direct.reshape(rows // 2, 2, cols // 2, 2, channels).mean(axis=(1, 3))
    context = _upsample(block(pooled, "context"))
    return convolve(block(np.concatenate((direct, context), axis=2), "decode"), "out")


def _gain(
    parent: np.ndarray, pitch: np.ndarray, delta: np.ndarray, params: dict[str, np.ndarray]
) -> np.ndarray:
    def local(values: np.ndarray) -> np.ndarray:
        if values.shape != parent.shape:
            values = values.reshape(len(parent), 3, -1, 3).mean(axis=(1, 3))
        return np.asarray(uniform_filter(values, int(params["width"])))

    def amplitude(values: np.ndarray) -> np.ndarray:
        return np.asarray(np.sqrt(np.maximum(local(np.square(values, dtype=float)), 0)))

    vertical, horizontal = np.gradient(parent.astype(float), *pitch)
    grade = amplitude(np.sqrt(np.maximum(0, uniform_filter(vertical**2 + horizontal**2, 5))))
    bend = laplace(parent.astype(float))
    curvature, detail = amplitude(bend), amplitude(delta)
    with np.errstate(divide="ignore", invalid="ignore"):
        descriptors = (
            grade,
            curvature / (grade * np.sqrt(np.prod(pitch))),
            local(abs(bend)) / curvature,
            detail / curvature,
            local(np.abs(delta, dtype=float)) / detail,
            amplitude(laplace(bend)) / curvature,
            amplitude(laplace(delta.astype(float))) / detail,
        )
        centered = np.log(np.stack(descriptors, axis=-1)) - params["center"]
    centered[~np.isfinite(centered)] = 0
    log_gain = params["intercept"] + np.sum(centered * params["coefficients"], axis=-1)
    return np.asarray(np.exp(np.clip(log_gain, *params["limits"])))


def predict(
    parent: np.ndarray,
    weights: np.ndarray,
    pitch: np.ndarray,
    params: dict[str, np.ndarray],
    *,
    legacy: bool = False,
) -> np.ndarray:
    """Produce calibrated increments before the native spherical area projection."""
    rows, cols = parent.shape
    if min(rows, cols) < 6 or rows % 2 or cols % 2 or weights.shape != (rows, 3):
        raise ValueError("E3 requires even parent dimensions and three child rows")
    features, scale = _features(parent.astype("f4"), pitch)

    def residual(values: np.ndarray) -> np.ndarray:
        output = _network(values, params, legacy=legacy)
        grouped = (output * scale[..., None]).reshape(rows, cols, 3, 3)
        mean = (grouped.mean(axis=3) * weights.astype("f4")[:, None, :]).sum(axis=2)
        groups = grouped - mean[:, :, None, None]
        return np.asarray(groups.transpose(0, 2, 1, 3).reshape(rows * 3, cols * 3))

    direct = residual(features)
    features[..., :5] *= -1
    features[..., 6:] *= -1
    delta = (direct - residual(features)) / 2
    gain = _gain(parent, pitch, delta, params)
    return np.asarray(gain.repeat(3, 0).repeat(3, 1) * delta, dtype="f4")


class E3Field:
    LEGACY_GENERATOR = "native-e3-multiscale-v1"
    GENERATOR = "native-e3-multiscale-v2"
    GENERATORS = (LEGACY_GENERATOR, GENERATOR)
    tier = "30m"

    def __init__(self, store: TerrainPyramid, *, generator: str = GENERATOR) -> None:
        if generator not in self.GENERATORS:
            raise ValueError("Unknown E3 generator")
        self.store = store
        self.params = load_weights()
        self.identity = {
            "generator": generator,
            "model": "e3-phase-multiscale-v1",
            "model_revision": REVISION,
            "weights_sha256": str(self.params["model_sha256"]),
            "curve_sha256": str(self.params["curve_sha256"]),
            "halo": HALO,
        }

    def detail(self, terrain: CubeTerrain, tile: Tile) -> tuple[np.ndarray, dict[str, Any]]:
        from .cube_refinement import parent_support

        grid = terrain.grid
        face, left, top, right, bottom = grid.bounds(tile)
        size = grid.level(3).size
        row, col = top // 3, left // 3
        height, width = (bottom - top) // 3, (right - left) // 3
        center = (face * size + row + height // 2) * size + col + width // 2
        vectors = pixel_directions(center + np.array([0, size, 1]), size)
        pitch = np.linalg.norm(vectors[1:] - vectors[0], axis=1) * grid.radius_km * 1000
        ids = parent_support(grid, tile, HALO + 1)
        ids = ids[
            1 - row % 2 : len(ids) - 1 + (row + height) % 2,
            1 - col % 2 : ids.shape[1] - 1 + (col + width) % 2,
        ]
        parent = terrain.sample(3, ids)
        delta = predict(
            parent,
            np.full((len(parent), 3), 1 / 3),
            pitch,
            self.params,
            legacy=self.identity["generator"] == self.LEGACY_GENERATOR,
        )
        start, first = 3 * (HALO + row % 2), 3 * (HALO + col % 2)
        core = delta[start : start + 3 * height, first : first + 3 * width]
        return core.astype(float), {
            **self.identity,
            "pitch_m": pitch.tolist(),
            "parent_sha256": hashlib.sha256(parent.astype("<f8").tobytes()).hexdigest(),
            "detail_sha256": _array_sha256(core),
        }
