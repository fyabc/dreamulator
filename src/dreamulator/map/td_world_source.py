"""Publish the scientific inputs used by the world-to-region TD exporter."""

from __future__ import annotations

import gzip
import hashlib
import struct
from dataclasses import dataclass
from typing import TYPE_CHECKING, BinaryIO

import msgpack
import numpy as np

from .elevation_input import read_elevation_source, world_elevation_source
from .export import find_mesh_file, load_climate_monthly, load_surface_grid
from .grid_columns import cell_column
from .mesh_columns import cube_grid_spec
from .models import CubeSurfaceGrid
from .region_inputs import conditioning_fields

if TYPE_CHECKING:
    from pathlib import Path

    from .manager import MapManager
    from .models import ElevationImportSource
    from .terrain_truth import TruthRaster

MAX_NATIVE_PIXELS = 4096 * 2048
MAX_BROWSER_TRUTH_PIXELS = 8192 * 4096


def native_terrain_key(source: ElevationImportSource) -> str:
    return hashlib.sha256(f"v1:{source.model_dump_json()}".encode()).hexdigest()


def _browser_truth(truth: TruthRaster) -> bool:
    return (
        truth.meta["encoding"]["dtype"] == "uint16"
        and truth.width * truth.height <= MAX_BROWSER_TRUTH_PIXELS
    )


@dataclass(frozen=True)
class TerrainInputs:
    """The files a TD packet is computed from, resolved for one planet."""

    map_dir: Path
    mesh_path: Path
    native_key: str | None
    retained: tuple[ElevationImportSource, Path] | None
    truth_hash: str | None = None


def terrain_inputs(manager: MapManager, planet: str) -> TerrainInputs | None:
    """Resolve the mesh and monthly climate of a planet, None without either.

    Split from :func:`terrain_packet` so a caller that caches packets can
    fingerprint the inputs without computing the packet.
    """
    from .layout import PlanetLayout

    map_dir = manager._maps_dir(planet)
    mesh_path = find_mesh_file(map_dir) if map_dir is not None else None
    if map_dir is None or mesh_path is None:
        return None
    layout = PlanetLayout.for_planet(map_dir, planet)
    if not layout.exists("climate_monthly_msgpack"):
        return None
    from .terrain_truth import read_truth

    truth = read_truth(map_dir)
    retained = (
        world_elevation_source(manager.world_dir, manager.branch, planet)
        if truth is None or not _browser_truth(truth)
        else None
    )
    return TerrainInputs(
        map_dir,
        mesh_path,
        native_terrain_key(retained[0]) if retained else None,
        retained,
        None if truth is None else str(truth.meta.get("sha256")),
    )


def terrain_source(
    manager: MapManager, planet: str
) -> tuple[bytes, tuple[ElevationImportSource, Path] | None]:
    """Keep mesh and monthly climate together, using the same directory as the CLI."""
    inputs = terrain_inputs(manager, planet)
    if inputs is None:
        return msgpack.packb(None), None
    packet = terrain_packet(inputs.map_dir, inputs.mesh_path, inputs.native_key)
    return packet, inputs.retained


def terrain_packet(
    map_dir: Path,
    mesh_path: Path,
    native_key: str | None = None,
    *,
    truth: TruthRaster | None = None,
) -> bytes:
    """Encode co-registered conditioning fields from a single climate result directory."""
    mesh = load_surface_grid(mesh_path)
    cube = isinstance(mesh, CubeSurfaceGrid)
    try:
        temperature, precipitation = load_climate_monthly(map_dir, grid=mesh if cube else None)
    except (KeyError, TypeError) as error:
        raise ValueError("Invalid TD monthly climate file") from error
    if (
        not mesh.cells
        or temperature.shape != (len(mesh.cells), 12)
        or precipitation.shape != temperature.shape
        or not np.isfinite(temperature).all()
        or not np.isfinite(precipitation).all()
        or (precipitation < 0).any()
    ):
        raise ValueError("TD climate must match the selected mesh and contain twelve valid months")
    geometry = (
        {"version": 2, "grid": cube_grid_spec(mesh)}
        if isinstance(mesh, CubeSurfaceGrid)
        else {"version": 1, "positions": np.asarray(mesh.cell_xyz, dtype="<f8").tobytes()}
    )
    heights = cell_column(mesh.cells, "elevation")
    from .terrain_truth import read_truth

    if truth is None:
        truth = read_truth(map_dir)
    truth_raster = None
    if truth is not None:
        from .pipeline_types import xyz_to_lonlat

        lon, lat = xyz_to_lonlat(*mesh.cell_xyz.T)
        heights = truth.sample(np.asarray(lon), np.asarray(lat))
        if _browser_truth(truth):
            truth_raster = {
                "width": truth.width,
                "height": truth.height,
                "offset_m": truth.encoding["offset_m"],
                "scale_m": truth.encoding["scale_m"],
                "sha256": truth.meta["sha256"],
            }
    fields = conditioning_fields(heights, temperature, precipitation)
    packet: bytes = msgpack.packb(
        {
            **geometry,
            "cells": len(mesh.cells),
            "fields": {
                name: values.astype("<f8", copy=False).tobytes() for name, values in fields.items()
            },
            "native": native_key,
            **({"truth": truth_raster} if truth_raster is not None else {}),
        }
    )
    return packet


def write_native_terrain(stream: BinaryIO, retained: tuple[ElevationImportSource, Path]) -> None:
    """Write the retained source in metres without the display PNG's requantization."""
    source, path = retained
    width, height = source.provenance.source_resolution
    if width * height > MAX_NATIVE_PIXELS:
        raise ValueError("Native TD source exceeds the browser's 8,388,608-pixel limit")
    values = read_elevation_source(source, path, native=True).metres
    if values.shape != (height, width) or not np.isfinite(values).all():
        raise ValueError("Native TD elevation does not match the retained source metadata")
    with gzip.GzipFile(
        fileobj=stream, mode="wb", compresslevel=1, mtime=0, filename=""
    ) as compressed:
        compressed.write(struct.pack("<II", width, height))
        for start in range(0, height, 32):
            compressed.write(values[start : start + 32].astype("<f8", copy=False).tobytes())
