"""Verify the official map heightmap used by an EPS run."""

from __future__ import annotations

import hashlib
import io
from dataclasses import dataclass
from typing import TYPE_CHECKING

import numpy as np
import yaml
from PIL import Image

from dreamulator.gcm.to_mesh import spectral_smooth
from dreamulator.map.elevation_codec import decode_elevation
from dreamulator.map.manager import MapManager
from dreamulator.map.models import MapMetadata

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path


class EpsTerrainError(ValueError):
    """The EPS surface could not be verified against the formal map."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class FormalEpsRaster:
    """The exchange PNG and its decoding parameters from the current map overlays."""

    path: Path
    file_version: tuple[int, int, int, int, int]
    min_m: float
    max_m: float
    sea_level_m: float

    @classmethod
    def resolve(cls, world: Path, planet: str, branch: str | None) -> FormalEpsRaster:
        """Resolve the same PNG and metadata that the map API gives the browser."""
        maps = MapManager(world, branch)
        path = maps.find_map_artifact(planet, "exchange_png")
        metadata = maps.find_map_artifact(planet, "map_yaml")
        if path is None or metadata is None:
            raise EpsTerrainError("eps_raster_unavailable", "The official elevation map is missing")
        meta = MapMetadata.model_validate(yaml.safe_load(metadata.read_text(encoding="utf-8")))
        stat = path.stat()
        return cls(
            path,
            (stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size),
            meta.elevation_min_m,
            meta.elevation_max_m,
            meta.sea_level_m,
        )

    def version(self, png: bytes) -> dict[str, str | float | int]:
        """Bind the file contents to the dimensions and height decoding used by EPS."""
        with Image.open(io.BytesIO(png)) as image:
            width, height = image.size
        return {
            "sha256": hashlib.sha256(png).hexdigest(),
            "width": width,
            "height": height,
            "min_m": self.min_m,
            "max_m": self.max_m,
            "sea_level_m": self.sea_level_m,
        }

    def matches_boundary(
        self,
        png: bytes,
        latitude_deg: list[float],
        resolution: int,
        longitude_count: int,
        elevation_m: list[float],
        land_mask: Sequence[int],
    ) -> bool:
        """Reconstruct the EPS-resolved surface for older unversioned archives."""
        pixels = decode_elevation(png).astype(np.float32)
        lat = np.asarray(latitude_deg)
        if self._matches_pixels(pixels, lat, resolution, longitude_count, elevation_m, land_mask):
            return True
        # Early previews could read a grayscale PNG via Canvas, which retained
        # the high byte of each 16-bit sample. Imported maps used the full PNG.
        high_bytes = np.rint(pixels.astype(np.float64) * 65535).astype(np.uint16) >> 8
        pixels = high_bytes.astype(np.float32) / np.float32(255)
        return self._matches_pixels(
            pixels, lat, resolution, longitude_count, elevation_m, land_mask
        )

    def _matches_pixels(
        self,
        pixels: np.ndarray,
        lat: np.ndarray,
        resolution: int,
        nlon: int,
        elevation_m: list[float],
        land_mask: Sequence[int],
    ) -> bool:
        """Compare the saved land mask and spectrally truncated elevation."""

        def metres(values: np.ndarray) -> np.ndarray:
            return (
                self.min_m
                + values.astype(np.float64) * (self.max_m - self.min_m)
                - self.sea_level_m
            )

        nlat = lat.size
        ny, nx = pixels.shape
        longitude = np.arange(nlon) * (2 * np.pi / nlon) * (180 / np.pi)
        x = (np.remainder(np.remainder(longitude + 180, 360) + 360, 360) / 360 * nx).astype(int)
        y = np.minimum(ny - 1, ((90 - lat) / 180 * ny).astype(int))
        centre = metres(pixels[y[:, None], x])
        land = centre > 0
        if not np.array_equal(land.ravel(), land_mask):
            return False

        rows = 90 - (np.arange(ny) + 0.5) * 180 / ny
        row = np.searchsorted(-(lat[:-1] + lat[1:]) / 2, -rows)
        columns = (np.arange(nx) + 0.5) * 360 / nx - 180
        col = np.floor(columns * nlon / 360 + 0.5).astype(int) % nlon
        weights = np.cos(np.deg2rad(rows))
        area = np.zeros(nlat * nlon)
        height = np.zeros_like(area)
        for first in range(0, ny, 64):
            block = slice(first, first + 64)
            values = metres(pixels[block])
            indices = row[block, None] * nlon + col
            weight = np.where(values > 0, weights[block, None], 0)
            area += np.bincount(indices.ravel(), weight.ravel(), minlength=area.size)
            height += np.bincount(indices.ravel(), (values * weight).ravel(), minlength=area.size)
        raw = np.divide(height, area, out=centre.ravel().copy(), where=area > 0).reshape(land.shape)
        raw[~land] = 0
        spectral = spectral_smooth(raw[::-1], lat[::-1], None, max_degree=resolution)[::-1]
        # Identical boundary inputs can differ in the order of floating-point sums.
        return bool(np.allclose(spectral.ravel(), elevation_m, atol=1e-5, rtol=0))
