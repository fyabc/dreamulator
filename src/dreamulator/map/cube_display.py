"""Lossless EAC terrain for the map and a reduced, display-only first frame."""

from __future__ import annotations

import json
import re
import zlib
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from pathlib import Path

import numpy as np

from .cube_grid import FRAMES, unfolded_pixels
from .layout import PlanetLayout
from .terrain_truth import read_cube_codes


@dataclass(frozen=True)
class CubeDisplay:
    directory: Path
    meta: dict[str, Any]

    @property
    def source(self) -> dict[str, Any]:
        cube = self.meta["cube"]
        size = int(cube["face_pixels"])
        preview = next((size // f for f in (4, 2) if size // f >= 320 and not size % f), size)
        return {
            "projection": "eac-v1",
            "revision": cube["sha256"],
            "size": size,
            "preview": preview,
            "frames": FRAMES.tolist(),
            "offset_m": self.meta["encoding"]["offset_m"],
            "scale_m": self.meta["encoding"]["scale_m"],
        }


def display_source(directories: list[Path], meta: dict[str, Any]) -> CubeDisplay | None:
    """Inherit an entire terrain source, never an ancestor's unrelated face file."""
    for directory in directories:
        layout = PlanetLayout.for_planet(directory)
        path = layout.read_path("truth_json")
        if path is None:
            continue
        truth = json.loads(path.read_text(encoding="utf-8"))
        cube = truth.get("cube")
        if not cube or not layout.read_path("truth_cube"):
            return None
        product = meta.get("terrain_product")
        if product is not None and (
            product.get("authority") != "cube"
            or product.get("cube_sha256") != cube.get("sha256")
            or product.get("face_pixels") != cube.get("face_pixels")
        ):
            raise ValueError("Native terrain does not match the map product")
        if (
            not truth.get("sha256")
            or truth["sha256"] != (meta.get("truth") or {}).get("hash")
            or cube.get("projection") != "eac-v1"
            or not re.fullmatch("[0-9a-f]{64}", cube.get("sha256", ""))
            or truth.get("encoding", {}).get("dtype") != "uint16"
            or not 0 < cube["face_pixels"] <= 4096
        ):
            return None
        return CubeDisplay(directory, truth)
    return None


def padded_face(codes: np.ndarray, face: int) -> np.ndarray:
    """One halo pixel from the correct rotated neighbour for bilinear filtering."""
    size = codes.shape[-1]
    values = np.empty((size + 2, size + 2), dtype="<u2")
    values[1:-1, 1:-1] = codes[face]
    axis = np.arange(-1, size + 1)
    for edge in (-1, size):
        border = np.full_like(axis, edge)
        for x, y in ((axis, border), (border, axis)):
            f, col, row = unfolded_pixels(face, size, x, y)
            values[y + 1, x + 1] = codes[f, row, col]
    # Three faces meet here. All three bilinear footprints must agree.
    for i, j in ((0, 1), (-1, -2)):
        for k, adjacent in ((0, 1), (-1, -2)):
            values[i, k] = round(
                (int(values[j, k]) + int(values[i, adjacent]) + int(values[j, adjacent])) / 3
            )
    return values


def encode_cube(codes: np.ndarray, size: int) -> bytes:
    """Gzip of six padded uint16 little-endian faces, delta coded along each row."""
    factor, rem = divmod(codes.shape[-1], size)
    if rem or not factor:
        raise ValueError("Invalid cube display size")
    if factor != 1:
        blocks = codes.reshape(6, size, factor, size, factor)
        codes = np.rint(blocks.mean(axis=(2, 4))).astype("<u2")
    stream = zlib.compressobj(level=3, wbits=31)
    chunks = []
    for face in range(6):
        values = padded_face(codes, face)
        values[:, 1:] -= values[:, :-1]
        chunks.append(stream.compress(values))
    return b"".join(chunks) + stream.flush()


def cube_packet(display: CubeDisplay, revision: str, size: int) -> bytes:
    spec = display.source
    if revision != spec["revision"] or size not in (spec["size"], spec["preview"]):
        raise ValueError("Unavailable cube terrain revision or size")
    return encode_cube(read_cube_codes(display.directory, display.meta), size)
