"""Portable two-bit siting evidence. Keep the native grid, including unresolved basins."""

from __future__ import annotations

import base64
import hashlib
import zlib
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import numpy as np

from dreamulator.map.published_terrain import pyramid_root

if TYPE_CHECKING:
    from pathlib import Path

    from dreamulator.map.manager import MapManager

# Low pair first. Rivers remain traversable at this scale.
LAND, SEA, LAKE, BASIN = range(4)
SCHEMA = "siting-water-v1"


def _pack(values: np.ndarray) -> bytes:
    flat = values.ravel()
    pad = (-len(flat)) % 4
    if pad:
        flat = np.pad(flat, (0, pad))
    packed = flat[::4] | flat[1::4] << 2 | flat[2::4] << 4 | flat[3::4] << 6
    return bytes(packed)


@dataclass
class WaterGrid:
    width: int
    height: int
    packed: bytes
    revision: str | None = None
    cube: bool = False
    stale: bool = False

    @property
    def spec(self) -> dict[str, Any]:
        frames = None
        if self.cube:
            from dreamulator.map.cube_grid import FRAMES

            frames = FRAMES.tolist()
        return dict(
            frames=frames,
            schema=SCHEMA,
            width=self.width,
            height=self.height,
            projection="eac-v1" if self.cube else "equirectangular",
            revision=self.revision,
            stale=self.stale,
        )

    def document(self) -> dict[str, Any]:
        return dict(
            self.spec,
            sha256=hashlib.sha256(self.packed).hexdigest(),
            zlib_base64=base64.b64encode(zlib.compress(self.packed, 3)).decode("ascii"),
        )

    def sample(self, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
        """Radians, north positive. Use the exact same cell addresses as the root."""
        if self.cube:
            from dreamulator.map.cube_grid import inverse

            x, y = np.broadcast_arrays(lon, lat)
            vector = np.stack([np.cos(y) * np.cos(x), np.cos(y) * np.sin(x), np.sin(y)], axis=-1)
            face, uv = inverse(vector)
            col, row = np.moveaxis(np.minimum((uv * self.width).astype(int), self.width - 1), -1, 0)
            index = (face * self.width + row) * self.width + col
        else:
            col = np.floor((0.5 + lon / (2 * np.pi)) * self.width).astype(int) % self.width
            row = np.clip(
                np.floor((0.5 - lat / np.pi) * self.height).astype(int), 0, self.height - 1
            )
            index = row * self.width + col
        return np.asarray(
            (np.frombuffer(self.packed, np.uint8)[index // 4] >> ((index % 4) * 2)) & 3
        )


def model_water(codes: np.ndarray, stale: bool) -> WaterGrid:
    """Pack the solver's actual terrain/mesh evidence, without another full-size raster."""
    h, w = codes.shape[-2:]
    flat = codes.ravel()
    parts = []
    for start in range(0, flat.size, 2**18):
        rows = flat[start : start + 2**18]
        parts.append(_pack(np.where(rows == 0, SEA, np.where(rows == 1, LAKE, LAND)).astype("u1")))
    return WaterGrid(w, h, b"".join(parts), cube=codes.ndim == 3, stale=stale)


def active_root(manager: MapManager, planet: str) -> tuple[Path, str] | None:
    # An inherited root cannot see through a branch's own terrain or climate.
    for directory in manager.map_overlay_dirs(planet):
        pointer = pyramid_root(directory) / "current"
        if pointer.is_file():
            return directory, pointer.read_text(encoding="utf-8").strip()
        if (directory / "terrain").exists() or (directory / "climate").exists():
            break
    return None


def registered_water(manager: MapManager | None, planet: str) -> tuple[WaterGrid | None, bool]:
    root = active_root(manager, planet) if manager else None
    if root is None:
        return None, False
    # Keep the offline routing dependencies out of quick builds and Pyodide.
    from dreamulator.map.terrain_pyramid import StaleHydrologyError, TerrainPyramid
    from dreamulator.map.world_hydrology import OCEAN

    directory, revision = root
    try:
        bodies, spill = TerrainPyramid.siting_columns(directory, revision)
    except StaleHydrologyError:
        return None, True
    parts = []
    flat = bodies.ravel()
    for start in range(0, flat.size, 2**18):
        codes = flat[start : start + 2**18]
        result = np.zeros(codes.shape, np.uint8)
        result[codes == OCEAN] = SEA
        lake = (codes < 0) & (codes != OCEAN)
        result[lake] = (
            LAKE if bodies.ndim == 3 else np.where(spill[-codes[lake] - 1] > 0, LAKE, BASIN)
        )
        parts.append(_pack(result))
    h, w = bodies.shape[-2:]
    return WaterGrid(w, h, b"".join(parts), revision, bodies.ndim == 3), False


def with_water_status(data: dict[str, Any], world: Path, branch: str | None) -> dict[str, Any]:
    """Annotate the response, never mutate a cached or authored settlement document."""
    from dreamulator.map.manager import MapManager

    planet = data.get("planet", {}).get("id")
    if (
        not planet
        or not isinstance(planet, str)
        or "/" in planet
        or "\\" in planet
        or planet in (".", "..")
    ):
        return data
    from dreamulator.map.terrain_pyramid import checked_water_manifest
    from dreamulator.map.window_catalog import revision_dir

    try:
        root = active_root(MapManager(world, branch), planet)
        if root:
            directory, revision = root
            manifest = revision_dir(pyramid_root(directory), revision) / "manifest.json"
            checked_water_manifest(manifest.read_bytes(), revision)
    except (OSError, ValueError):
        return dict(data, water_update_available=True)
    return with_water_revision(data, root[1] if root else None)


def with_water_revision(data: dict[str, Any], revision: str | None) -> dict[str, Any]:
    """Compare against the active root or a verified published window catalog."""
    items = data.get("inputs", {}).get("hydrology") or []
    record = next(
        (item for item in items if isinstance(item, dict) and item.get("schema") == SCHEMA), {}
    )
    if revision != (record.get("revision") or None) or record.get("stale"):
        return dict(data, water_update_available=True)
    return data
